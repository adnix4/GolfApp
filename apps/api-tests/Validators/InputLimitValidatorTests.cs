using System.ComponentModel.DataAnnotations;
using System.Reflection;
using GolfFundraiserPro.Api.Common.Validation;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Auction;
using GolfFundraiserPro.Api.Features.Events;
using GolfFundraiserPro.Api.Features.League;
using GolfFundraiserPro.Api.Features.Mobile;
using GolfFundraiserPro.Api.Features.QR;
using GolfFundraiserPro.Api.Features.Sponsors;
using Xunit;

namespace WebAPI.Tests.Validators;

/// <summary>
/// Out-of-range values the API used to accept, and now rejects with a message
/// a person can act on (TestingToDoList TT13). InputBoundsAuditTests proves
/// every field HAS a limit; these prove the limits that matter are the right
/// ones and say the right thing.
/// </summary>
public class InputLimitValidatorTests
{
    private static string[] Errors<T>(FluentValidation.IValidator<T> v, T req) =>
        v.Validate(req).Errors.Select(e => e.ErrorMessage).ToArray();

    /// <summary>DataAnnotations, the way MVC runs them for one object.</summary>
    private static string[] AttributeErrors(object model)
    {
        var results = new List<ValidationResult>();
        Validator.TryValidateObject(model, new ValidationContext(model), results, validateAllProperties: true);
        return results.Select(r => r.ErrorMessage ?? "").ToArray();
    }

    // ── Auction ────────────────────────────────────────────────────────────

    private static CreateAuctionItemRequest Item() => new()
    {
        Title = "Golf Getaway", AuctionType = "Silent", StartingBidCents = 10_000, BidIncrementCents = 500,
    };

    [Fact]
    public void A_normal_auction_item_is_valid() =>
        Assert.Empty(Errors(new CreateAuctionItemRequestValidator(), Item()));

    [Theory]
    [InlineData(-1)]
    [InlineData(InputLimits.MaxMoneyCents + 1)]
    public void Starting_bid_must_be_within_0_and_the_stripe_cap(int cents)
    {
        var errors = Errors(new CreateAuctionItemRequestValidator(), Item() with { StartingBidCents = cents });
        Assert.Contains("Starting bid must be between $0.00 and $999,999.99.", errors);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-500)]
    public void A_zero_or_negative_bid_increment_is_rejected(int cents) =>
        Assert.NotEmpty(Errors(new CreateAuctionItemRequestValidator(), Item() with { BidIncrementCents = cents }));

    [Fact]
    public void Buy_now_must_be_above_the_starting_bid() =>
        Assert.Contains("Buy-now price must be more than the starting bid.",
            Errors(new CreateAuctionItemRequestValidator(), Item() with { BuyNowPriceCents = 10_000 }));

    [Fact]
    public void Photo_and_denomination_lists_are_capped()
    {
        var errors = Errors(new CreateAuctionItemRequestValidator(), Item() with
        {
            PhotoUrls = Enumerable.Repeat("/uploads/x.png", 11).ToList(),
            DonationDenominations = Enumerable.Repeat(500, 13).ToList(),
        });
        Assert.Equal(2, errors.Count(e => e.Contains("at most")));
    }

    [Fact]
    public void Update_applies_the_same_money_limits() =>
        Assert.NotEmpty(Errors(new UpdateAuctionItemRequestValidator(),
            new UpdateAuctionItemRequest { BidIncrementCents = 0 }));

    [Theory]
    [InlineData(0)]
    [InlineData(-100)]
    [InlineData(InputLimits.MaxMoneyCents + 1)]
    public void Bids_and_pledges_must_be_positive_and_chargeable(int cents)
    {
        // A donation item with no minimum used to take a $0 or negative pledge,
        // which lowered the fundraising total.
        var player = Guid.NewGuid();
        Assert.NotEmpty(Errors(new PlaceBidRequestValidator(),
            new PlaceBidRequest { PlayerId = player, AmountCents = cents, SessionToken = "t" }));
        Assert.NotEmpty(Errors(new PledgeRequestValidator(),
            new PledgeRequest { PlayerId = player, AmountCents = cents, SessionToken = "t" }));
    }

    [Fact]
    public void A_one_cent_bid_passes_the_shape_check()
    {
        // The item's own minimum is the service's job (BID_TOO_LOW); the validator only bounds.
        Assert.Empty(Errors(new PlaceBidRequestValidator(),
            new PlaceBidRequest { PlayerId = Guid.NewGuid(), AmountCents = 1, SessionToken = "t" }));
    }

    // ── League ─────────────────────────────────────────────────────────────

    [Fact]
    public void Group_size_query_value_is_limited_to_1_to_5()
    {
        var p = typeof(LeagueController).GetMethod(nameof(LeagueController.GeneratePairings))!
            .GetParameters().Single(x => x.Name == "maxPerGroup");
        var range = p.GetCustomAttribute<RangeAttribute>()!;
        Assert.False(range.IsValid(0));
        Assert.True(range.IsValid(4));
        Assert.False(range.IsValid(6));
    }

    private static CreateSeasonRequest Season() => new()
    {
        Name = "2027", TotalRounds = 10, RoundsCounted = 8, StandingMethod = "TotalNet",
        StartDate = new DateOnly(2027, 4, 1), EndDate = new DateOnly(2027, 9, 1),
    };

    [Fact]
    public void A_normal_season_is_valid() =>
        Assert.Empty(Errors(new CreateSeasonRequestValidator(), Season()));

    [Fact]
    public void Season_rejects_zero_rounds_counting_more_than_played_and_unknown_methods()
    {
        var v = new CreateSeasonRequestValidator();
        Assert.NotEmpty(Errors(v, Season() with { TotalRounds = 0 }));
        Assert.Contains("Rounds counted can't be more than the season's total rounds.",
            Errors(v, Season() with { RoundsCounted = 11 }));
        Assert.Contains("Standing method must be TotalNet or AverageNet.",
            Errors(v, Season() with { StandingMethod = "Bogus" }));
        Assert.NotEmpty(Errors(v, Season() with { EndDate = new DateOnly(2027, 3, 1) }));
    }

    [Theory]
    [InlineData(-1.0)]
    [InlineData(54.1)]
    public void Handicaps_stay_within_0_and_54(double index)
    {
        Assert.NotEmpty(Errors(new OverrideHandicapRequestValidator(),
            new OverrideHandicapRequest { NewIndex = index, Reason = "r" }));
        Assert.NotEmpty(Errors(new UpdateMemberRequestValidator(),
            new UpdateMemberRequest { HandicapIndex = index }));
    }

    [Theory]
    [InlineData(-10.1)]
    [InlineData(54.1)]
    public void Flight_bounds_stay_within_minus_10_and_54(double bound) =>
        Assert.NotEmpty(Errors(new CreateFlightRequestValidator(),
            new CreateFlightRequest { Name = "A", MinHandicap = bound }));

    [Fact]
    public void A_flight_may_name_plus_handicaps() =>
        Assert.Empty(Errors(new CreateFlightRequestValidator(),
            new CreateFlightRequest { Name = "A", MinHandicap = -2.5, MaxHandicap = 0 }));

    [Fact]
    public void A_flight_max_below_its_min_is_rejected() =>
        Assert.Contains("Maximum handicap can't be below the minimum.",
            Errors(new CreateFlightRequestValidator(), new CreateFlightRequest { Name = "A", MinHandicap = 20, MaxHandicap = 10 }));

    [Theory]
    [InlineData(0, 4)]
    [InlineData(19, 4)]
    [InlineData(1, 0)]
    [InlineData(1, 21)]
    public void League_scores_need_a_real_hole_and_score(short hole, short gross) =>
        Assert.NotEmpty(Errors(new SubmitLeagueScoreRequestValidator(),
            new SubmitLeagueScoreRequest { MemberId = Guid.NewGuid(), HoleNumber = hole, GrossScore = gross }));

    [Fact]
    public void A_pairing_group_holds_at_most_five_golfers() =>
        Assert.NotEmpty(Errors(new SavePairingsRequestValidator(), new SavePairingsRequest
        {
            Groups = [new PairingGroupInput { MemberIds = Enumerable.Range(0, 6).Select(_ => Guid.NewGuid()).ToList() }],
        }));

    // ── Sponsors ───────────────────────────────────────────────────────────

    [Theory]
    [InlineData("javascript:alert(1)")]
    [InlineData("data:text/html,<script>alert(1)</script>")]
    [InlineData("ftp://example.com")]
    public void Sponsor_websites_must_be_http_on_create_and_on_edit(string url)
    {
        // Edit had no validator at all before TT13; create accepted any absolute URI.
        Assert.NotEmpty(Errors(new CreateSponsorRequestValidator(),
            new CreateSponsorRequest { Name = "Acme", WebsiteUrl = url }));
        Assert.NotEmpty(Errors(new UpdateSponsorRequestValidator(),
            new UpdateSponsorRequest { WebsiteUrl = url }));
    }

    [Fact]
    public void Sponsor_logo_rules_apply_on_edit_too() =>
        Assert.NotEmpty(Errors(new UpdateSponsorRequestValidator(),
            new UpdateSponsorRequest { LogoUrl = "//evil.example/logo.png" }));

    [Fact]
    public void Sponsor_hole_placements_must_be_real_holes()
    {
        var bad = new SponsorPlacementsDto { HoleNumbers = [0, 19] };
        Assert.Equal(2, Errors(new CreateSponsorRequestValidator(),
            new CreateSponsorRequest { Name = "Acme", Placements = bad }).Length);
        Assert.Equal(2, Errors(new UpdateSponsorRequestValidator(),
            new UpdateSponsorRequest { Placements = bad }).Length);
    }

    [Fact]
    public void An_undefined_sponsor_tier_number_is_rejected() =>
        // JsonStringEnumConverter accepts integers, so "tier": 99 binds to (SponsorTier)99.
        Assert.NotEmpty(AttributeErrors(new UpdateSponsorRequest { Tier = (SponsorTier)99 }));

    // ── Events ─────────────────────────────────────────────────────────────

    [Theory]
    [InlineData(-1, null, null)]
    [InlineData(InputLimits.MaxMoneyCents + 1, null, null)]
    [InlineData(null, 0, null)]
    [InlineData(null, EventLimits.MaxTeams + 1, null)]
    [InlineData(null, null, 0)]
    [InlineData(null, null, 61)]
    public void Event_config_numbers_are_bounded(int? fee, int? maxTeams, int? interval) =>
        Assert.NotEmpty(AttributeErrors(new EventConfigDto
            { EntryFeeCents = fee, MaxTeams = maxTeams, TeeIntervalMinutes = interval }));

    [Theory]
    [InlineData("red")]
    [InlineData("#12345")]
    [InlineData("#1234567")]
    [InlineData("url(javascript:x)")]
    public void Theme_override_colors_must_be_hex(string color) =>
        Assert.Contains(HexColor.Message, AttributeErrors(new ThemeOverrideDto { Primary = color }));

    [Fact]
    public void A_hex_theme_override_is_valid() =>
        Assert.Empty(AttributeErrors(new ThemeOverrideDto { Primary = "#31572c", Surface = "#FFFFFF" }));

    [Fact]
    public void An_undefined_event_status_number_is_rejected() =>
        Assert.NotEmpty(AttributeErrors(new UpdateEventRequest { Status = (EventStatus)42 }));

    [Theory]
    [InlineData(0)]
    [InlineData(InputLimits.MaxYardage + 1)]
    public void Yardage_must_be_a_real_distance(int yards) =>
        Assert.NotEmpty(AttributeErrors(new CourseHoleRequest { HoleNumber = 1, YardageWhite = yards }));

    [Fact]
    public void A_course_has_at_most_18_holes()
    {
        var holes = Enumerable.Range(1, 19).Select(n => new CourseHoleRequest { HoleNumber = (short)n }).ToList();
        Assert.NotEmpty(Errors(new AttachCourseRequestValidator(), new AttachCourseRequest
            { Name = "C", Address = "A", City = "X", State = "Y", Holes = holes }));
    }

    [Theory]
    [InlineData((short)9, true)]
    [InlineData((short)18, true)]
    [InlineData((short)12, false)]
    public void Events_have_9_or_18_holes(short holes, bool ok)
    {
        var errors = Errors(new UpdateEventRequestValidator(), new UpdateEventRequest { Holes = holes });
        Assert.Equal(ok, !errors.Contains("Holes must be either 9 or 18."));
    }

    // ── QR / Mobile ────────────────────────────────────────────────────────

    [Fact]
    public void An_undefined_qr_type_is_rejected() =>
        Assert.NotEmpty(Errors(new GenerateQrRequestValidator(), new GenerateQrRequest { Types = [(QrType)77] }));

    [Fact]
    public void A_sync_batch_is_capped() =>
        Assert.NotEmpty(AttributeErrors(new BatchSyncRequest
        {
            EventId = Guid.NewGuid(), TeamId = Guid.NewGuid(), SessionToken = "t",
            Scores = Enumerable.Range(0, BatchSyncLimits.MaxScores + 1)
                .Select(_ => new PendingScoreInput { HoleNumber = 1, GrossScore = 4 }).ToList(),
        }));

    // ── The bounding validators themselves ─────────────────────────────────

    [Fact]
    public void OneOf_and_MaxCount_pass_null_and_say_what_is_allowed()
    {
        var oneOf = new OneOfValidator<object, short?>([9, 18]);
        var ctx = new FluentValidation.ValidationContext<object>(new object());
        Assert.True(oneOf.IsValid(ctx, null));
        Assert.False(oneOf.IsValid(ctx, 12));

        var max = new ListMaxCount<object, int>(2);
        Assert.True(max.IsValid(ctx, null));
        Assert.True(max.IsValid(ctx, [1, 2]));
        Assert.False(max.IsValid(ctx, [1, 2, 3]));
    }
}
