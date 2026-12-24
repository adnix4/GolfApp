using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Stripe;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.Payments;
using GolfFundraiserPro.Api.Features.Settings;
using GolfFundraiserPro.Api.Features.SuperAdmin;
using ValidationException = GolfFundraiserPro.Api.Common.Middleware.ValidationException;

namespace GolfFundraiserPro.Api.Features.SetupRequests;

/// <summary>
/// The paid "Have GFP set this up" service. An organizer describes the event
/// or league they want and pays (card, through Stripe); the Super Admin starts
/// it, builds it inside a support session with the create form prefilled from
/// the request, and marks it complete, which emails the organizer.
///
/// AwaitingPayment → Paid → InProgress → Completed; Cancelled from anything
/// but Completed. The Super Admin can also take a request by phone and record
/// it as paid offline or waived.
/// </summary>
public class SetupRequestService
{
    private readonly ApplicationDbContext _db;
    private readonly PlatformSettingsService _settings;
    private readonly EmailService _email;
    private readonly UserManager<ApplicationUser> _users;
    private readonly IConfiguration _config;
    private readonly IHostEnvironment _env;
    private readonly ILogger<SetupRequestService> _log;

    public SetupRequestService(
        ApplicationDbContext db, PlatformSettingsService settings, EmailService email,
        UserManager<ApplicationUser> users, IConfiguration config, IHostEnvironment env,
        ILogger<SetupRequestService> log)
    {
        _db = db; _settings = settings; _email = email; _users = users; _config = config; _env = env; _log = log;
    }

    private bool CardPaymentAvailable => PaymentsService.IsUsableStripeKey(_config["STRIPE_SECRET_KEY"]);

    // ── ORGANIZER ─────────────────────────────────────────────────────────────

    public async Task<SetupOfferResponse> GetOfferAsync(CancellationToken ct)
    {
        var s = await _settings.GetSetupServiceAsync(ct);
        return new SetupOfferResponse
        {
            Event  = Offered(s.Event),
            League = Offered(s.League),
            CardPaymentAvailable = CardPaymentAvailable,
        };
    }

    private static SetupOfferItem? Offered(SetupOfferDto o) =>
        o.Enabled && o.PriceCents >= SetupRequestRules.MinPriceCents ? new SetupOfferItem(o.PriceCents, o.Description) : null;

    public async Task<List<SetupRequestResponse>> ListForOrgAsync(Guid orgId, CancellationToken ct)
    {
        var rows = await _db.SetupRequests.AsNoTracking().Include(r => r.Organization)
            .Where(r => r.OrgId == orgId)
            .OrderByDescending(r => r.CreatedAt)
            .ToListAsync(ct);
        return rows.Select(r => ToResponse(r, forAdmin: false)).ToList();
    }

    public async Task<SetupRequestResponse> GetForOrgAsync(Guid orgId, Guid id, CancellationToken ct) =>
        ToResponse(await FindForOrgAsync(orgId, id, tracked: false, ct), forAdmin: false);

    /// <summary>
    /// The organizer asks. The row is saved first, so a request survives a
    /// Stripe outage (it waits as AwaitingPayment, payable later or by
    /// arrangement); then a card payment is started when Stripe is set up.
    /// </summary>
    public async Task<SetupPaymentResponse> CreateAsync(
        Guid orgId, string userId, CreateSetupRequestRequest req, CancellationToken ct)
    {
        var offer = await _settings.GetSetupServiceAsync(ct);
        var item  = Offered(req.Kind == SetupRequestKind.Event ? offer.Event : offer.League)
            ?? throw new ValidationException(req.Kind == SetupRequestKind.Event
                ? "Event setup isn't offered right now."
                : "League setup isn't offered right now.");

        var user = await _users.FindByIdAsync(userId)
                   ?? throw new ForbiddenException("Your account was not found.");
        // Tracked, so EF fills in row.Organization for the notice and response.
        var org  = await _db.Organizations.FirstOrDefaultAsync(o => o.Id == orgId, ct)
                   ?? throw new NotFoundException("Organization", orgId);

        var row = NewRow(orgId, req, user.DisplayName, user.Email ?? string.Empty, item.PriceCents);
        row.RequestedByUserId = userId;
        _db.SetupRequests.Add(row);
        await _db.SaveChangesAsync(ct);

        _log.LogInformation("Setup request {Id} ({Kind}) from org {Org}", row.Id, row.Kind, orgId);
        await NotifySuperAdminsAsync(row, "New setup request", ct);

        var secret = CardPaymentAvailable ? await TryStartCardPaymentAsync(row, ct) : null;
        return new SetupPaymentResponse { Request = ToResponse(row, forAdmin: false), ClientSecret = secret };
    }

    /// <summary>
    /// A card payment for a request still awaiting one: the open intent's
    /// secret if it can still be paid, else a new intent.
    /// </summary>
    public async Task<SetupPaymentResponse> PayAsync(Guid orgId, Guid id, CancellationToken ct)
    {
        var row = await FindForOrgAsync(orgId, id, tracked: true, ct);
        if (row.Status != SetupRequestStatus.AwaitingPayment)
            throw new ValidationException("This request doesn't need paying.");
        if (!CardPaymentAvailable)
            throw new ValidationException("Card payment isn't available. The GFP team will contact you to arrange payment.");

        StripeConfiguration.ApiKey = _config["STRIPE_SECRET_KEY"];
        if (row.StripePaymentIntentId is { } piId)
        {
            try
            {
                var pi = await new PaymentIntentService().GetAsync(piId, cancellationToken: ct);
                if (pi.Status == "succeeded")
                {
                    await ApplyPaymentAsync(pi, ct);
                    var paid = await FindForOrgAsync(orgId, id, tracked: false, ct);
                    return new SetupPaymentResponse { Request = ToResponse(paid, forAdmin: false) };
                }
                if (pi.Status is "requires_payment_method" or "requires_confirmation" or "requires_action")
                    return new SetupPaymentResponse { Request = ToResponse(row, forAdmin: false), ClientSecret = pi.ClientSecret };
            }
            catch (StripeException ex)
            {
                _log.LogWarning(ex, "Setup request {Id}: could not read intent {Pi}; starting a new one", id, piId);
            }
        }

        var secret = await TryStartCardPaymentAsync(row, ct)
            ?? throw new ValidationException("Card payment is unavailable right now. Please try again later.");
        return new SetupPaymentResponse { Request = ToResponse(row, forAdmin: false), ClientSecret = secret };
    }

    /// <summary>
    /// The browser's word that Stripe took the card. The intent is fetched and
    /// checked here (amount, and that it belongs to this request), so an id
    /// alone can't mark anything paid. The webhook is the backstop.
    /// </summary>
    public async Task<SetupRequestResponse> ConfirmPaymentAsync(Guid orgId, Guid id, string paymentIntentId, CancellationToken ct)
    {
        await FindForOrgAsync(orgId, id, tracked: false, ct);
        StripeConfiguration.ApiKey = _config["STRIPE_SECRET_KEY"];
        PaymentIntent pi;
        try
        {
            pi = await new PaymentIntentService().GetAsync(paymentIntentId, cancellationToken: ct);
        }
        catch (StripeException ex)
        {
            _log.LogWarning(ex, "Setup request {Id}: could not verify intent {Pi}", id, paymentIntentId);
            throw new ValidationException("Payment could not be verified.");
        }
        if (!pi.Metadata.TryGetValue("setup_request_id", out var raw) || raw != id.ToString())
            throw new ValidationException("Payment could not be verified.");

        await ApplyPaymentAsync(pi, ct);
        return ToResponse(await FindForOrgAsync(orgId, id, tracked: false, ct), forAdmin: false);
    }

    /// <summary>
    /// Marks the request behind a succeeded intent paid. From the webhook and
    /// the confirm endpoint; idempotent. Returns false for an intent that isn't
    /// a setup payment.
    /// </summary>
    public async Task<bool> ApplyPaymentAsync(PaymentIntent pi, CancellationToken ct)
    {
        if (pi.Status != "succeeded") return false;
        if (pi.Metadata is null
            || !pi.Metadata.TryGetValue("setup_request", out var flag) || flag != "true"
            || !pi.Metadata.TryGetValue("setup_request_id", out var raw) || !Guid.TryParse(raw, out var id))
            return false;

        var row = await _db.SetupRequests.Include(r => r.Organization).FirstOrDefaultAsync(r => r.Id == id, ct);
        if (row is null)
        {
            _log.LogWarning("Setup request {Id} from intent {Pi} no longer exists", id, pi.Id);
            return false;
        }
        if (row.PaidAt is not null) return true;   // already recorded

        if (pi.Amount < row.PriceCents)
        {
            _log.LogError("Setup request {Id}: intent {Pi} paid {Paid}¢ of {Price}¢; not marked paid",
                id, pi.Id, pi.Amount, row.PriceCents);
            return false;
        }

        row.PaidAt                = DateTime.UtcNow;
        row.PaidVia               = SetupPaymentMethod.Card;
        row.StripePaymentIntentId = pi.Id;
        if (row.Status == SetupRequestStatus.AwaitingPayment)
            row.Status = SetupRequestStatus.Paid;
        else if (row.Status == SetupRequestStatus.Cancelled)
            row.AdminNotes = AppendNote(row.AdminNotes, "Card payment arrived after the request was cancelled — refund it in Stripe.");
        await _db.SaveChangesAsync(ct);

        _log.LogInformation("Setup request {Id} paid by card ({Amount}¢, pi={Pi})", id, pi.Amount, pi.Id);
        await NotifySuperAdminsAsync(row, "Setup request paid", ct);
        return true;
    }

    /// <summary>The organizer withdraws a request they haven't paid for.</summary>
    public async Task<SetupRequestResponse> CancelByOrganizerAsync(Guid orgId, Guid id, CancellationToken ct)
    {
        var row = await FindForOrgAsync(orgId, id, tracked: true, ct);
        if (row.Status != SetupRequestStatus.AwaitingPayment)
            throw new ValidationException("A paid request can only be cancelled by the GFP team. Contact us and we'll sort it out.");
        await CancelOpenIntentAsync(row, ct);
        row.Status      = SetupRequestStatus.Cancelled;
        row.CancelledAt = DateTime.UtcNow;
        await _db.SaveChangesAsync(ct);
        return ToResponse(row, forAdmin: false);
    }

    // ── SUPER ADMIN ───────────────────────────────────────────────────────────

    public async Task<List<SetupRequestResponse>> ListAllAsync(CancellationToken ct)
    {
        var rows = await _db.SetupRequests.AsNoTracking().Include(r => r.Organization)
            .OrderByDescending(r => r.CreatedAt)
            .Take(500)
            .ToListAsync(ct);
        return rows.Select(r => ToResponse(r, forAdmin: true)).ToList();
    }

    /// <summary>A request taken by phone or email, entered by the Super Admin for the org.</summary>
    public async Task<SetupRequestResponse> AdminCreateAsync(
        Guid orgId, AdminCreateSetupRequestRequest req, CancellationToken ct)
    {
        var org = await _db.Organizations.FirstOrDefaultAsync(o => o.Id == orgId, ct);
        if (org is null || org.Slug == SuperAdminService.PlatformOrgSlug)
            throw new NotFoundException("Organization", orgId);

        var offer = await _settings.GetSetupServiceAsync(ct);
        var price = req.PriceCents
                    ?? (req.Request.Kind == SetupRequestKind.Event ? offer.Event.PriceCents : offer.League.PriceCents);
        if (req.PaidVia is null && price < SetupRequestRules.MinPriceCents)
            throw new ValidationException("Set a price of at least $1.00, or record it as paid offline or waived.");

        var row = NewRow(orgId, req.Request, req.ContactName.Trim(), req.ContactEmail.Trim(), price);
        if (req.PaidVia is { } via)
        {
            row.Status  = SetupRequestStatus.Paid;
            row.PaidVia = via;
            row.PaidAt  = DateTime.UtcNow;
        }
        row.AdminNotes = AppendNote(null, req.Note ?? (req.PaidVia is { } v ? $"Entered by the Super Admin; {Describe(v)}." : "Entered by the Super Admin."));
        _db.SetupRequests.Add(row);
        await _db.SaveChangesAsync(ct);
        return ToResponse(row, forAdmin: true);
    }

    public async Task<SetupRequestResponse> MarkPaidAsync(Guid id, MarkSetupPaidRequest req, CancellationToken ct)
    {
        var row = await FindAsync(id, ct);
        if (row.Status != SetupRequestStatus.AwaitingPayment)
            throw new ValidationException("Only a request awaiting payment can be marked paid.");
        await CancelOpenIntentAsync(row, ct);
        row.Status     = SetupRequestStatus.Paid;
        row.PaidVia    = req.Via;
        row.PaidAt     = DateTime.UtcNow;
        row.AdminNotes = AppendNote(row.AdminNotes, req.Note ?? $"Marked {Describe(req.Via)}.");
        await _db.SaveChangesAsync(ct);
        return ToResponse(row, forAdmin: true);
    }

    /// <summary>Paid → InProgress. Starting one already in progress is fine (the Super Admin resumes it).</summary>
    public async Task<SetupRequestResponse> StartAsync(Guid id, CancellationToken ct)
    {
        var row = await FindAsync(id, ct);
        if (row.Status == SetupRequestStatus.Paid)
        {
            row.Status    = SetupRequestStatus.InProgress;
            row.StartedAt = DateTime.UtcNow;
            await _db.SaveChangesAsync(ct);
        }
        else if (row.Status != SetupRequestStatus.InProgress)
        {
            throw new ValidationException(row.Status == SetupRequestStatus.AwaitingPayment
                ? "This request hasn't been paid for yet. Mark it paid (or waived) first."
                : $"This request is {row.Status.ToString().ToLowerInvariant()}.");
        }
        return ToResponse(row, forAdmin: true);
    }

    /// <summary>
    /// Links what was built and emails the organizer that it's ready. The
    /// event or league must be the org's, and of the kind asked for.
    /// </summary>
    public async Task<SetupRequestResponse> CompleteAsync(Guid id, CompleteSetupRequest req, CancellationToken ct)
    {
        var row = await FindAsync(id, ct);
        if (row.Status is not (SetupRequestStatus.InProgress or SetupRequestStatus.Paid))
            throw new ValidationException("Start the request before completing it.");

        string builtName;
        string path;
        if (row.Kind == SetupRequestKind.Event)
        {
            if (req.EventId is not { } eventId) throw new ValidationException("Choose the event you set up.");
            var evt = await _db.Events.AsNoTracking().FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == row.OrgId, ct)
                      ?? throw new ValidationException("That event isn't one of this organization's.");
            row.EventId = evt.Id; builtName = evt.Name; path = $"/events/{evt.Id}";
        }
        else
        {
            if (req.LeagueId is not { } leagueId) throw new ValidationException("Choose the league you set up.");
            var league = await _db.Leagues.AsNoTracking().FirstOrDefaultAsync(l => l.Id == leagueId && l.OrgId == row.OrgId, ct)
                         ?? throw new ValidationException("That league isn't one of this organization's.");
            row.LeagueId = league.Id; builtName = league.Name; path = $"/leagues/{league.Id}";
        }

        row.Status      = SetupRequestStatus.Completed;
        row.StartedAt ??= DateTime.UtcNow;
        row.CompletedAt = DateTime.UtcNow;
        if (!string.IsNullOrWhiteSpace(req.Message)) row.AdminNotes = AppendNote(row.AdminNotes, $"Told the organizer: {req.Message.Trim()}");
        await _db.SaveChangesAsync(ct);

        await EmailReadyAsync(row, builtName, path, req.Message, ct);
        return ToResponse(row, forAdmin: true);
    }

    /// <summary>
    /// Cancels anything not yet completed. A card payment is not refunded
    /// here: the Super Admin refunds it in Stripe (the note says so).
    /// </summary>
    public async Task<SetupRequestResponse> CancelAsync(Guid id, CancelSetupRequest req, CancellationToken ct)
    {
        var row = await FindAsync(id, ct);
        if (row.Status is SetupRequestStatus.Completed or SetupRequestStatus.Cancelled)
            throw new ValidationException($"This request is already {row.Status.ToString().ToLowerInvariant()}.");
        await CancelOpenIntentAsync(row, ct);
        row.Status      = SetupRequestStatus.Cancelled;
        row.CancelledAt = DateTime.UtcNow;
        var note = req.Note?.Trim();
        if (row.PaidVia == SetupPaymentMethod.Card)
            note = string.IsNullOrEmpty(note) ? "Cancelled; refund the card payment in Stripe." : $"{note} (Refund the card payment in Stripe.)";
        row.AdminNotes = AppendNote(row.AdminNotes, string.IsNullOrEmpty(note) ? "Cancelled." : note);
        await _db.SaveChangesAsync(ct);
        return ToResponse(row, forAdmin: true);
    }

    // ── HELPERS ───────────────────────────────────────────────────────────────

    private static SetupRequest NewRow(Guid orgId, CreateSetupRequestRequest req, string contactName, string contactEmail, int price)
    {
        object details = req.Kind == SetupRequestKind.Event ? req.Event! : req.League!;
        return new SetupRequest
        {
            Id           = Guid.NewGuid(),
            OrgId        = orgId,
            Kind         = req.Kind,
            Status       = SetupRequestStatus.AwaitingPayment,
            ContactName  = contactName,
            ContactEmail = contactEmail,
            ContactPhone = string.IsNullOrWhiteSpace(req.ContactPhone) ? null : req.ContactPhone.Trim(),
            DetailsJson  = JsonSerializer.Serialize(details, PlatformSettingsService.Json),
            PriceCents   = price,
            CreatedAt    = DateTime.UtcNow,
        };
    }

    private async Task<SetupRequest> FindForOrgAsync(Guid orgId, Guid id, bool tracked, CancellationToken ct)
    {
        var q = _db.SetupRequests.Include(r => r.Organization).Where(r => r.Id == id && r.OrgId == orgId);
        if (!tracked) q = q.AsNoTracking();
        return await q.FirstOrDefaultAsync(ct) ?? throw new NotFoundException("Setup request", id);
    }

    private async Task<SetupRequest> FindAsync(Guid id, CancellationToken ct) =>
        await _db.SetupRequests.Include(r => r.Organization).FirstOrDefaultAsync(r => r.Id == id, ct)
        ?? throw new NotFoundException("Setup request", id);

    /// <summary>A PaymentIntent for the request's price, or null (logged) if Stripe refuses.</summary>
    private async Task<string?> TryStartCardPaymentAsync(SetupRequest row, CancellationToken ct)
    {
        StripeConfiguration.ApiKey = _config["STRIPE_SECRET_KEY"];
        var title = Title(row);
        try
        {
            var pi = await new PaymentIntentService().CreateAsync(new PaymentIntentCreateOptions
            {
                Amount             = row.PriceCents,
                Currency           = "usd",
                ReceiptEmail       = string.IsNullOrEmpty(row.ContactEmail) ? null : row.ContactEmail,
                PaymentMethodTypes = new List<string> { "card" },
                Description        = $"GFP {row.Kind.ToString().ToLowerInvariant()} setup — {title}",
                Metadata           = new Dictionary<string, string>
                {
                    ["setup_request"]    = "true",
                    ["setup_request_id"] = row.Id.ToString(),
                    ["org_id"]           = row.OrgId.ToString(),
                },
            }, cancellationToken: ct);
            row.StripePaymentIntentId = pi.Id;
            await _db.SaveChangesAsync(ct);
            return pi.ClientSecret;
        }
        catch (StripeException ex)
        {
            _log.LogError(ex, "Setup request {Id}: could not start a card payment", row.Id);
            return null;
        }
    }

    private async Task CancelOpenIntentAsync(SetupRequest row, CancellationToken ct)
    {
        if (row.StripePaymentIntentId is not { } piId || row.PaidAt is not null || !CardPaymentAvailable) return;
        try
        {
            StripeConfiguration.ApiKey = _config["STRIPE_SECRET_KEY"];
            await new PaymentIntentService().CancelAsync(piId, cancellationToken: ct);
        }
        catch (StripeException ex)
        {
            _log.LogInformation(ex, "Setup request {Id}: intent {Pi} not cancelled (already final?)", row.Id, piId);
        }
    }

    private async Task NotifySuperAdminsAsync(SetupRequest row, string subject, CancellationToken ct)
    {
        try
        {
            var admins = await _users.GetUsersInRoleAsync("SuperAdmin");
            var html =
                $"<p><strong>{WebUtility.HtmlEncode(row.Organization?.Name ?? "An organization")}</strong> — " +
                $"{row.Kind.ToString().ToLowerInvariant()} setup: <strong>{WebUtility.HtmlEncode(Title(row))}</strong></p>" +
                $"<p>Status: {row.Status}. Price: ${row.PriceCents / 100m:0.00}. Contact: {WebUtility.HtmlEncode(row.ContactName)} " +
                $"({WebUtility.HtmlEncode(row.ContactEmail)}{(row.ContactPhone is null ? "" : ", " + WebUtility.HtmlEncode(row.ContactPhone))}).</p>" +
                $"<p><a href=\"{WebUtility.HtmlEncode(AccountLinks.AdminBaseUrl(_config, _env))}/admin/setup-requests\">Open the setup queue</a></p>";
            foreach (var admin in admins.Where(a => !string.IsNullOrEmpty(a.Email)))
                await _email.SendTransactionalAsync(admin.Email!, admin.DisplayName, $"{subject}: {Title(row)}", html, ct);
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Setup request {Id}: Super Admin notice not sent", row.Id);
        }
    }

    private async Task EmailReadyAsync(SetupRequest row, string builtName, string path, string? message, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(row.ContactEmail)) return;
        var kind = row.Kind == SetupRequestKind.Event ? "event" : "league";
        var html =
            $"<p>Hi {WebUtility.HtmlEncode(row.ContactName)},</p>" +
            $"<p>Your {kind} <strong>{WebUtility.HtmlEncode(builtName)}</strong> is set up and ready for you.</p>" +
            (string.IsNullOrWhiteSpace(message) ? "" : $"<p>{WebUtility.HtmlEncode(message.Trim()).Replace("\n", "<br>")}</p>") +
            $"<p><a href=\"{WebUtility.HtmlEncode(AccountLinks.AdminBaseUrl(_config, _env) + path)}\">Open it in Golf Fundraiser Pro</a></p>" +
            "<p>Reply to this email if you'd like anything changed.</p>";
        try
        {
            await _email.SendTransactionalAsync(row.ContactEmail, row.ContactName, $"Your {kind} is ready: {builtName}", html, ct);
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Setup request {Id}: ready email to the organizer failed", row.Id);
        }
    }

    private static string Describe(SetupPaymentMethod via) => via switch
    {
        SetupPaymentMethod.Offline => "paid offline",
        SetupPaymentMethod.Waived  => "no charge (waived)",
        _                          => "paid by card",
    };

    internal static string AppendNote(string? existing, string note)
    {
        var line = $"{DateTime.UtcNow:yyyy-MM-dd} {note.Trim()}";
        var all  = string.IsNullOrEmpty(existing) ? line : $"{existing}\n{line}";
        return all.Length <= 2000 ? all : all[^2000..];
    }

    private static string Title(SetupRequest row)
    {
        try
        {
            return row.Kind == SetupRequestKind.Event
                ? JsonSerializer.Deserialize<EventSetupDetails>(row.DetailsJson, PlatformSettingsService.Json)?.EventName ?? "(unnamed)"
                : JsonSerializer.Deserialize<LeagueSetupDetails>(row.DetailsJson, PlatformSettingsService.Json)?.LeagueName ?? "(unnamed)";
        }
        catch (JsonException) { return "(unreadable)"; }
    }

    private static SetupRequestResponse ToResponse(SetupRequest r, bool forAdmin)
    {
        EventSetupDetails?  ev = null;
        LeagueSetupDetails? lg = null;
        try
        {
            if (r.Kind == SetupRequestKind.Event) ev = JsonSerializer.Deserialize<EventSetupDetails>(r.DetailsJson, PlatformSettingsService.Json);
            else                                  lg = JsonSerializer.Deserialize<LeagueSetupDetails>(r.DetailsJson, PlatformSettingsService.Json);
        }
        catch (JsonException) { /* shown without details */ }

        return new SetupRequestResponse
        {
            Id           = r.Id,
            OrgId        = r.OrgId,
            OrgName      = r.Organization?.Name ?? string.Empty,
            Kind         = r.Kind.ToString(),
            Status       = r.Status.ToString(),
            Title        = ev?.EventName ?? lg?.LeagueName ?? string.Empty,
            ContactName  = r.ContactName,
            ContactEmail = r.ContactEmail,
            ContactPhone = r.ContactPhone,
            Event        = ev,
            League       = lg,
            PriceCents   = r.PriceCents,
            PaidVia      = r.PaidVia?.ToString(),
            EventId      = r.EventId,
            LeagueId     = r.LeagueId,
            AdminNotes   = forAdmin ? r.AdminNotes : null,
            CreatedAt    = r.CreatedAt,
            PaidAt       = r.PaidAt,
            StartedAt    = r.StartedAt,
            CompletedAt  = r.CompletedAt,
            CancelledAt  = r.CancelledAt,
        };
    }
}
