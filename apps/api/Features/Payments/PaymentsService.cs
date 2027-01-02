using Microsoft.EntityFrameworkCore;
using Stripe;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;

namespace GolfFundraiserPro.Api.Features.Payments;

public class PaymentsService
{
    private readonly ApplicationDbContext _db;
    private readonly IConfiguration _config;
    private readonly ILogger<PaymentsService> _logger;
    private readonly StripeApi _stripe;

    public PaymentsService(
        ApplicationDbContext db,
        IConfiguration config,
        ILogger<PaymentsService> logger,
        StripeApi? stripe = null)
    {
        _db     = db;
        _config = config;
        _logger = logger;
        _stripe = stripe ?? new StripeApi(config);
    }

    /// <summary>
    /// Creates a Stripe SetupIntent (or reuses an existing one) and returns
    /// the client_secret for Stripe Elements on the client.
    /// Also ensures a Stripe Customer exists for this player.
    /// </summary>
    public async Task<string> CreateSetupIntentAsync(
        Guid playerId, string sessionToken, CancellationToken ct = default)
    {
        var player = await _db.Players.FirstOrDefaultAsync(p => p.Id == playerId, ct)
            ?? throw new Common.Middleware.NotFoundException("Player", playerId);

        // Authorization: only the player themselves (proven by the /join session
        // token) may attach a card to their Stripe customer.
        if (!Common.PlayerSessionAuth.Matches(player.SessionToken, sessionToken))
            throw new Common.Middleware.NotFoundException("Player", playerId);

        return await CreateSetupIntentCoreAsync(player, ct);
    }

    /// <summary>
    /// Same SetupIntent, authorized by event staff instead of the golfer.
    /// </summary>
    /// <remarks>
    /// For the golfer who cannot or will not use the app: staff key the card in
    /// at the registration desk or at auction checkout, with the cardholder
    /// standing there. The card itself goes straight to Stripe from the browser,
    /// so it never reaches this API.
    ///
    /// Authorization is org+event ownership of the player rather than a session
    /// token. The session-token path above is untouched — a golfer's own device
    /// still cannot attach a card to somebody else's account.
    /// </remarks>
    public async Task<string> CreateSetupIntentForStaffAsync(
        Guid orgId, Guid eventId, Guid playerId, CancellationToken ct = default)
    {
        var player = await LoadPlayerForStaffAsync(orgId, eventId, playerId, ct);
        return await CreateSetupIntentCoreAsync(player, ct);
    }

    private async Task<string> CreateSetupIntentCoreAsync(Player player, CancellationToken ct)
    {
        RequireStripeForCards();
        try
        {
            return await CreateSetupIntentAtStripeAsync(player, ct);
        }
        catch (StripeException ex)
        {
            _logger.LogError(ex, "Could not start card setup for player {PlayerId}", player.Id);
            throw new Common.Middleware.ValidationException(CardsUnavailable);
        }
    }

    private const string CardsUnavailable =
        "Cards can't be saved right now. Please try again later, or pay by cash or check at the desk.";

    /// <summary>
    /// Without a working key Stripe rejects every call, which reached golfers and
    /// staff as a server error. Say so before asking for a card instead.
    /// </summary>
    private void RequireStripeForCards()
    {
        if (!IsStripeConfigured)
            throw new Common.Middleware.ValidationException(
                "Cards can't be saved for this event yet. Please pay by cash or check at the desk.");
    }

    private async Task<string> CreateSetupIntentAtStripeAsync(Player player, CancellationToken ct)
    {
        var playerId = player.Id;

        // Ensure Stripe customer exists
        string stripeCustomerId;
        if (!string.IsNullOrEmpty(player.StripeCustomerId))
        {
            stripeCustomerId = player.StripeCustomerId;
        }
        else
        {
            var customer = await _stripe.Customers.CreateAsync(new CustomerCreateOptions
            {
                Email    = player.Email,
                Name     = $"{player.FirstName} {player.LastName}",
                Metadata = new Dictionary<string, string> { ["player_id"] = player.Id.ToString() }
            });
            stripeCustomerId = customer.Id;
            player.StripeCustomerId = stripeCustomerId;
            await _db.SaveChangesAsync(ct);
        }

        var intent = await _stripe.SetupIntents.CreateAsync(new SetupIntentCreateOptions
        {
            Customer           = stripeCustomerId,
            PaymentMethodTypes = new List<string> { "card" },
            Metadata           = new Dictionary<string, string> { ["player_id"] = playerId.ToString() }
        });

        return intent.ClientSecret;
    }

    /// <summary>
    /// Confirms a SetupIntent after client-side card entry, saves the PaymentMethod
    /// to the stripe_customers table, and marks the player as having a payment method.
    /// </summary>
    public async Task ConfirmSetupAsync(
        Guid playerId, string setupIntentId, string sessionToken, CancellationToken ct = default)
    {
        var player = await _db.Players.FirstOrDefaultAsync(p => p.Id == playerId, ct)
            ?? throw new Common.Middleware.NotFoundException("Player", playerId);

        // Authorization: same session-token gate as CreateSetupIntent.
        if (!Common.PlayerSessionAuth.Matches(player.SessionToken, sessionToken))
            throw new Common.Middleware.NotFoundException("Player", playerId);

        await ConfirmSetupCoreAsync(player, setupIntentId, ct);
    }

    /// <summary>
    /// Saves the card staff just entered on a golfer's behalf. Staff-authorized
    /// twin of <see cref="ConfirmSetupAsync"/>.
    /// </summary>
    public async Task ConfirmSetupForStaffAsync(
        Guid orgId, Guid eventId, Guid playerId, string setupIntentId, CancellationToken ct = default)
    {
        var player = await LoadPlayerForStaffAsync(orgId, eventId, playerId, ct);
        await ConfirmSetupCoreAsync(player, setupIntentId, ct);
    }

    /// <summary>
    /// Loads a player only if they really belong to an event this org owns —
    /// the staff-side equivalent of checking a session token.
    /// </summary>
    private async Task<Player> LoadPlayerForStaffAsync(
        Guid orgId, Guid eventId, Guid playerId, CancellationToken ct)
    {
        var owns = await _db.Events.AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);
        if (!owns) throw new Common.Middleware.NotFoundException("Event", eventId);

        return await _db.Players.FirstOrDefaultAsync(p => p.Id == playerId && p.EventId == eventId, ct)
            ?? throw new Common.Middleware.NotFoundException("Player", playerId);
    }

    private async Task ConfirmSetupCoreAsync(
        Player player, string setupIntentId, CancellationToken ct)
    {
        var playerId = player.Id;
        RequireStripeForCards();

        SetupIntent intent;
        PaymentMethod pm;
        try
        {
            intent = await _stripe.SetupIntents.GetAsync(setupIntentId, cancellationToken: ct);

            if (intent.Status != "succeeded")
                throw new Common.Middleware.ValidationException($"SetupIntent status is '{intent.Status}', expected 'succeeded'.");

            // The id comes from the caller, and anyone's card could be behind it.
            if (intent.Metadata is null || !intent.Metadata.TryGetValue("player_id", out var owner) || owner != playerId.ToString())
                throw new Common.Middleware.ValidationException("This card setup could not be verified. Please enter the card again.");

            pm = await _stripe.PaymentMethods.GetAsync(intent.PaymentMethodId, cancellationToken: ct);
        }
        catch (StripeException ex)
        {
            _logger.LogError(ex, "Could not confirm card setup for player {PlayerId}", playerId);
            throw new Common.Middleware.ValidationException(CardsUnavailable);
        }

        // Upsert stripe_customers record
        var existing = await _db.StripeCustomers.FirstOrDefaultAsync(sc => sc.PlayerId == playerId, ct);
        if (existing is null)
        {
            _db.StripeCustomers.Add(new StripeCustomer
            {
                Id                    = Guid.NewGuid(),
                PlayerId              = playerId,
                StripeCustomerId      = player.StripeCustomerId ?? intent.CustomerId,
                StripePaymentMethodId = pm.Id,
                CardBrand             = pm.Card?.Brand,
                CardLast4             = pm.Card?.Last4,
                CreatedAt             = DateTime.UtcNow,
            });
        }
        else
        {
            existing.StripeCustomerId      = intent.CustomerId;
            existing.StripePaymentMethodId = pm.Id;
            existing.CardBrand             = pm.Card?.Brand;
            existing.CardLast4             = pm.Card?.Last4;
        }

        player.HasPaymentMethod  = true;
        player.StripeCustomerId  = intent.CustomerId;

        await _db.SaveChangesAsync(ct);

        _logger.LogInformation("Player {PlayerId} saved card (pm={PaymentMethodId})", playerId, pm.Id);
    }

    /// <summary>
    /// Charges an auction winner off-session using their saved card, and records
    /// the outcome on the line. Throws a ValidationException saying what to do
    /// when the card isn't charged; the line is then Failed, and still owed.
    /// </summary>
    /// <remarks>
    /// Never bills a line twice. Two desks at once, or a retry after Stripe's
    /// answer was lost, send the same idempotency key, and Stripe then repeats
    /// its first answer instead of charging again. A refused attempt leaves its
    /// intent id on the line, which makes the next attempt's key a new one.
    /// </remarks>
    public async Task<string> ChargeWinnerAsync(
        Guid winnerId, CancellationToken ct = default)
    {
        var winner = await _db.AuctionWinners
            .Include(w => w.Player)
            .FirstOrDefaultAsync(w => w.Id == winnerId, ct)
            ?? throw new Common.Middleware.NotFoundException("AuctionWinner", winnerId);

        // The caller may have read this line before someone else settled it.
        await _db.Entry(winner).ReloadAsync(ct);
        if (IsSettled(winner)) return winner.StripePaymentIntentId ?? string.Empty;

        var sc = await _db.StripeCustomers.FirstOrDefaultAsync(s => s.PlayerId == winner.PlayerId, ct)
            ?? throw new Common.Middleware.ValidationException("Player has no saved payment method.");

        // From here the work finishes even if the page that asked is closed: the
        // card may be charged, and that has to be written down.
        PaymentIntent pi;
        try
        {
            // An earlier attempt may have gone through, or still be with the bank.
            if (winner.StripePaymentIntentId is { } earlierId)
            {
                var earlier = await _stripe.PaymentIntents.GetAsync(earlierId, cancellationToken: CancellationToken.None);
                if (earlier.Status == "succeeded")
                {
                    await RecordChargeAsync(winner, earlier.Id, Domain.Enums.ChargeStatus.Succeeded);
                    return earlier.Id;
                }
                if (earlier.Status == "processing")
                    throw new Common.Middleware.ValidationException(
                        "The bank is still working on the last charge. Check again in a few minutes.");
            }

            pi = await _stripe.PaymentIntents.CreateAsync(new PaymentIntentCreateOptions
            {
                Amount              = winner.AmountCents,
                Currency            = "usd",
                Customer            = sc.StripeCustomerId,
                PaymentMethod       = sc.StripePaymentMethodId,
                Confirm             = true,
                OffSession          = true,
                Metadata            = new Dictionary<string, string>
                {
                    ["winner_id"]        = winnerId.ToString(),
                    ["auction_item_id"]  = winner.AuctionItemId.ToString(),
                    ["player_id"]        = winner.PlayerId.ToString(),
                }
            }, new RequestOptions
            {
                IdempotencyKey = $"winner-{winnerId:N}-{winner.StripePaymentIntentId ?? "first"}-{sc.StripePaymentMethodId}",
            }, CancellationToken.None);
        }
        catch (StripeException ex)
        {
            _logger.LogWarning(ex, "Auction winner {WinnerId} was not charged", winnerId);
            await RecordChargeAsync(winner, ex.StripeError?.PaymentIntent?.Id, Domain.Enums.ChargeStatus.Failed);
            throw new Common.Middleware.ValidationException(NotCharged(ex));
        }

        await RecordChargeAsync(winner, pi.Id, pi.Status switch
        {
            "succeeded" => Domain.Enums.ChargeStatus.Succeeded,
            "requires_action" or "requires_payment_method" => Domain.Enums.ChargeStatus.Failed,
            _ => winner.ChargeStatus,   // still processing: the webhook will say
        });
        return pi.Id;
    }

    /// <summary>A failure never replaces a payment that landed in the meantime.</summary>
    private async Task RecordChargeAsync(AuctionWinner winner, string? intentId, Domain.Enums.ChargeStatus outcome)
    {
        await _db.Entry(winner).ReloadAsync(CancellationToken.None);
        if (IsSettled(winner)) return;
        winner.StripePaymentIntentId = intentId ?? winner.StripePaymentIntentId;
        winner.ChargeStatus          = outcome;
        await _db.SaveChangesAsync(CancellationToken.None);
    }

    /// <summary>Nothing more is owed on the line: paid, or waived by the organizer.</summary>
    internal static bool IsSettled(AuctionWinner w) =>
        w.ChargeStatus is Domain.Enums.ChargeStatus.Succeeded or Domain.Enums.ChargeStatus.Waived;

    private static string NotCharged(StripeException ex) => ex.StripeError switch
    {
        { Code: "authentication_required" } =>
            "The bank wants the cardholder to approve this payment, which can't be done here. Take another card, cash or check.",
        { Type: "card_error" } => $"The card was not charged: it was declined. ({ex.StripeError.Message}) Take another card, cash or check.",
        _ => "The card could not be charged right now. Please try again, or take cash or check.",
    };

    /// <summary>
    /// Creates a Stripe PaymentIntent covering the per-golfer entry fee for one or
    /// more players (the registering golfer pays for everyone they registered).
    /// The Stripe Customer is created for the payer (first player). Returns the
    /// client_secret so the mobile app can confirm it with the Stripe card field.
    /// </summary>
    public async Task<string> CreateEntryFeePaymentIntentAsync(
        IReadOnlyList<Guid> playerIds, int feePerPlayerCents, string eventName, CancellationToken ct = default)
    {
        if (playerIds.Count == 0)
            throw new ArgumentException("At least one player is required.", nameof(playerIds));

        var payer = await _db.Players.FirstOrDefaultAsync(p => p.Id == playerIds[0], ct)
            ?? throw new Common.Middleware.NotFoundException("Player", playerIds[0]);

        // Ensure Stripe customer exists for the payer
        if (string.IsNullOrEmpty(payer.StripeCustomerId))
        {
            var customer = await _stripe.Customers.CreateAsync(new CustomerCreateOptions
            {
                Email    = payer.Email,
                Name     = $"{payer.FirstName} {payer.LastName}",
                Metadata = new Dictionary<string, string> { ["player_id"] = payer.Id.ToString() }
            });
            payer.StripeCustomerId = customer.Id;
            await _db.SaveChangesAsync(ct);
        }

        var pi = await _stripe.PaymentIntents.CreateAsync(new PaymentIntentCreateOptions
        {
            Amount             = feePerPlayerCents * playerIds.Count,
            Currency           = "usd",
            Customer           = payer.StripeCustomerId,
            PaymentMethodTypes = new List<string> { "card" },
            Metadata           = new Dictionary<string, string>
            {
                ["entry_fee"]      = "true",
                ["player_ids"]     = string.Join(",", playerIds),
                ["fee_per_player"] = feePerPlayerCents.ToString(),
                ["event_name"]     = eventName,
            },
            Description        = $"Entry fee — {eventName} ({playerIds.Count} golfer{(playerIds.Count == 1 ? "" : "s")})",
        });

        return pi.ClientSecret!;
    }

    /// <summary>
    /// Marks every golfer covered by a succeeded entry-fee PaymentIntent as paid.
    /// Called from the Stripe webhook and from the client confirm endpoint (the
    /// intent is always re-fetched/verified server-side first, so a caller can
    /// never mark players paid without a real Stripe payment). Idempotent.
    /// </summary>
    public async Task<bool> ApplyEntryFeePaymentAsync(PaymentIntent pi, CancellationToken ct = default)
    {
        if (pi.Status != "succeeded") return false;
        if (!pi.Metadata.TryGetValue("entry_fee", out var flag) || flag != "true") return false;
        if (!pi.Metadata.TryGetValue("player_ids", out var idsRaw)) return false;

        var playerIds = idsRaw.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(s => Guid.TryParse(s, out var g) ? g : Guid.Empty)
            .Where(g => g != Guid.Empty)
            .ToList();
        if (playerIds.Count == 0) return false;

        var feePerPlayer = pi.Metadata.TryGetValue("fee_per_player", out var feeRaw)
                           && int.TryParse(feeRaw, out var fee)
            ? fee
            : (int)(pi.Amount / playerIds.Count);

        var players = await _db.Players.Where(p => playerIds.Contains(p.Id)).ToListAsync(ct);
        foreach (var player in players.Where(p => p.EntryFeePaidCents == 0))
        {
            player.EntryFeePaidCents = feePerPlayer;
            player.EntryFeePaidAt    = DateTime.UtcNow;
        }
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Entry fee recorded for {Count} golfer(s) at {Fee}¢ each (pi={Pi})",
            players.Count, feePerPlayer, pi.Id);
        return true;
    }

    /// <summary>
    /// Client-driven confirmation fallback: the mobile app calls this right after
    /// Stripe confirms the card payment, so paid status appears immediately even
    /// before the webhook arrives. The intent is fetched from Stripe and verified
    /// there — the caller supplies only an id, never payment state.
    /// </summary>
    public async Task<bool> ConfirmEntryFeeAsync(string paymentIntentId, CancellationToken ct = default)
    {
        PaymentIntent pi;
        try
        {
            pi = await _stripe.PaymentIntents.GetAsync(paymentIntentId, cancellationToken: ct);
        }
        catch (StripeException ex)
        {
            // A10: unknown/garbage intent id from an anonymous caller is client
            // error, not a server fault — surface a 400 instead of a 500.
            _logger.LogWarning(ex, "Entry-fee confirm failed to verify intent {Pi}", paymentIntentId);
            throw new Common.Middleware.ValidationException("Payment could not be verified.");
        }

        return await ApplyEntryFeePaymentAsync(pi, ct);
    }

    // ── PUBLIC DONATIONS ──────────────────────────────────────────────────────

    /// <summary>
    /// True when a usable Stripe secret key is present; callers fall back to the
    /// offline pledge flow otherwise.
    ///
    /// The shipped .env templates carry REPLACE_WITH… placeholders, which are
    /// non-empty but rejected by Stripe. Treating those as "configured" would send
    /// donors to a card form that cannot possibly work, so they count as unset.
    /// </summary>
    public bool IsStripeConfigured => IsUsableStripeKey(_config["STRIPE_SECRET_KEY"]);

    internal static bool IsUsableStripeKey(string? key) =>
        !string.IsNullOrWhiteSpace(key)
        && key.StartsWith("sk_", StringComparison.Ordinal)
        && !key.Contains("REPLACE_WITH", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Creates a PaymentIntent for a public donation. Donors are anonymous — there
    /// is no player account and no saved card — so no Stripe Customer is created;
    /// the receipt email address travels on the intent instead.
    ///
    /// Does not persist anything: the caller saves the donation row only once this
    /// succeeds, so a Stripe outage cannot leave orphan pending rows behind.
    /// </summary>
    public async Task<string> CreateDonationPaymentIntentAsync(
        Donation donation, string eventName, CancellationToken ct = default)
    {
        var apiKey = _config["STRIPE_SECRET_KEY"];
        if (!IsUsableStripeKey(apiKey))
            throw new Common.Middleware.ValidationException("Online donations are not available for this event.");

        try
        {
            var pi = await _stripe.PaymentIntents.CreateAsync(new PaymentIntentCreateOptions
            {
                Amount             = donation.AmountCents,
                Currency           = "usd",
                ReceiptEmail       = donation.DonorEmail,
                PaymentMethodTypes = new List<string> { "card" },
                Metadata           = new Dictionary<string, string>
                {
                    ["donation"]    = "true",
                    ["donation_id"] = donation.Id.ToString(),
                    ["event_id"]    = donation.EventId.ToString(),
                    ["event_name"]  = eventName,
                },
                Description = $"Donation — {eventName}",
            }, cancellationToken: ct);

            donation.StripePaymentIntentId = pi.Id;
            return pi.ClientSecret!;
        }
        catch (StripeException ex)
        {
            // A misconfigured key or a Stripe outage is not the donor's fault and
            // not a server bug — surface it as a clean message so the widget can
            // say so instead of rendering a dead card form.
            _logger.LogError(ex, "Could not create donation PaymentIntent for event {Event}", eventName);
            throw new Common.Middleware.ValidationException(
                "Online donations are temporarily unavailable. Please try again later.");
        }
    }

    /// <summary>
    /// Marks the donation behind a succeeded PaymentIntent as collected, which is
    /// what makes it count toward the fundraising thermometer. Called from the
    /// Stripe webhook and from the client confirm endpoint. Idempotent.
    /// </summary>
    public async Task<bool> ApplyDonationPaymentAsync(PaymentIntent pi, CancellationToken ct = default)
    {
        if (pi.Status != "succeeded") return false;
        if (!pi.Metadata.TryGetValue("donation", out var flag) || flag != "true") return false;
        if (!pi.Metadata.TryGetValue("donation_id", out var idRaw)
            || !Guid.TryParse(idRaw, out var donationId)) return false;

        var donation = await _db.Donations.FirstOrDefaultAsync(d => d.Id == donationId, ct);
        if (donation is null)
        {
            _logger.LogWarning("Donation {Id} from intent {Pi} no longer exists", donationId, pi.Id);
            return false;
        }

        if (donation.PaidAt is not null) return true; // already recorded

        // Trust Stripe's amount over the row: a tampered client could have had the
        // row written at one amount and paid another.
        donation.AmountCents           = (int)pi.Amount;
        donation.StripePaymentIntentId = pi.Id;
        donation.PaidAt                = DateTime.UtcNow;
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Donation {Id} collected: {Amount}¢ (pi={Pi})", donation.Id, donation.AmountCents, pi.Id);
        return true;
    }

    /// <summary>
    /// Client-driven confirmation fallback for donations, mirroring
    /// <see cref="ConfirmEntryFeeAsync"/>: the browser calls this the moment Stripe
    /// confirms, so the thermometer moves without waiting for the webhook. The
    /// intent is re-fetched and verified server-side, so the caller cannot forge a
    /// donation by supplying an id alone.
    /// </summary>
    public async Task<bool> ConfirmDonationAsync(string paymentIntentId, CancellationToken ct = default)
    {
        PaymentIntent pi;
        try
        {
            pi = await _stripe.PaymentIntents.GetAsync(paymentIntentId, cancellationToken: ct);
        }
        catch (StripeException ex)
        {
            _logger.LogWarning(ex, "Donation confirm failed to verify intent {Pi}", paymentIntentId);
            throw new Common.Middleware.ValidationException("Payment could not be verified.");
        }

        return await ApplyDonationPaymentAsync(pi, ct);
    }
}
