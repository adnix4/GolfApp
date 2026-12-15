using GolfFundraiserPro.Api.Domain.Enums;

namespace GolfFundraiserPro.Api.Features.Awards;

/// <summary>
/// The player awards an organizer can switch on for an event. Each award
/// belongs to the formats where its metric means what its name says, and an
/// event only lists the awards for its own format (<see cref="ForEvent"/>).
///
/// Scramble awards are computed by <see cref="AwardCalculator"/>: there a
/// golfer's count means "shots of yours the team used".
/// Own-ball awards (Stroke, Best Ball, Stableford) are computed by
/// <see cref="OwnBallAwardCalculator"/>: there the counts are the golfer's own
/// strokes, so "most putts" would crown the worst putter (problemList AW3).
/// Match play has no player awards: its results depend on who played whom.
///
/// Keys are stored in events.awards_config — never rename one.
/// </summary>
public static class AwardCatalog
{
    // Scramble
    public const string Mvp            = "mvp";
    public const string BigHitter      = "big_hitter";
    public const string CupWhisperer   = "cup_whisperer";
    public const string GreenMonster   = "green_monster";
    public const string Workhorse      = "workhorse";
    public const string IceVeins       = "ice_veins";
    public const string BirdieMaker    = "birdie_maker";
    public const string SwissArmyKnife = "swiss_army_knife";
    public const string Cheerleader    = "cheerleader";

    // Stableford
    public const string PointsLeader   = "points_leader";

    // Best Ball
    public const string Anchor         = "anchor";
    public const string CarriedTheTeam = "carried_the_team";
    public const string Clutch         = "clutch";

    // Every own-ball format
    public const string FlatStick      = "flat_stick";
    public const string ParMachine     = "par_machine";
    public const string BirdieHunter   = "birdie_hunter";
    public const string DanceFloor     = "dance_floor";
    public const string NoThreePutts   = "no_three_putts";
    public const string BounceBack     = "bounce_back";
    public const string HotStreak      = "hot_streak";
    public const string ComebackKid    = "comeback_kid";
    public const string StrongFinish   = "strong_finish";
    public const string SteadyEddie    = "steady_eddie";
    public const string Snowman        = "snowman";

    /// <summary>Longest name an organizer may give an award.</summary>
    public const int MaxNameLength = 40;

    /// <summary>What an award's metric reads beyond per-golfer totals.</summary>
    public enum Needs
    {
        /// <summary>Per-golfer totals are enough (admin-typed holes count).</summary>
        Totals,
        /// <summary>The phone's drive/approach/putt split; admin-typed holes are skipped.</summary>
        ShotSplit,
        /// <summary>Course pars, plus totals (plus the split, for greens in regulation).</summary>
        Pars,
    }

    private static readonly IReadOnlySet<EventFormat> ScrambleOnly =
        new HashSet<EventFormat> { EventFormat.Scramble };
    private static readonly IReadOnlySet<EventFormat> OwnBall =
        new HashSet<EventFormat> { EventFormat.Stroke, EventFormat.BestBall, EventFormat.Stableford };
    private static readonly IReadOnlySet<EventFormat> BestBallOnly =
        new HashSet<EventFormat> { EventFormat.BestBall };
    private static readonly IReadOnlySet<EventFormat> StablefordOnly =
        new HashSet<EventFormat> { EventFormat.Stableford };

    /// <param name="Formats">The event formats this award is offered for.</param>
    /// <param name="MinEventHoles">Hidden on shorter events (Comeback Kid compares two nines).</param>
    public sealed record Definition(
        string Key,
        string DefaultName,
        string Description,
        bool   DefaultEnabled,
        Needs  Requires,
        IReadOnlySet<EventFormat> Formats,
        int    MinEventHoles = 0)
    {
        public bool AppliesTo(EventFormat format, int eventHoles) =>
            Formats.Contains(format) && eventHoles >= MinEventHoles;
    }

    public static readonly IReadOnlyList<Definition> All =
    [
        // ── Scramble ────────────────────────────────────────────────────────
        new(Mvp, "MVP",
            "Biggest share of the team's shots used, weighted by team size so every team competes evenly.",
            true, Needs.Totals, ScrambleOnly),
        new(BigHitter, "Big Hitter",
            "Most drives used.",
            true, Needs.ShotSplit, ScrambleOnly),
        new(CupWhisperer, "Cup Whisperer",
            "Most putts used.",
            true, Needs.ShotSplit, ScrambleOnly),
        new(GreenMonster, "Green Monster",
            "Most approach shots used.",
            true, Needs.ShotSplit, ScrambleOnly),
        new(Workhorse, "Workhorse",
            "Most shots used in total.",
            false, Needs.Totals, ScrambleOnly),
        new(IceVeins, "Ice Veins",
            "Most holes the team one-putted with this golfer's putt.",
            false, Needs.ShotSplit, ScrambleOnly),
        new(BirdieMaker, "Birdie Maker",
            "Most shots used on holes the team birdied or better.",
            false, Needs.Pars, ScrambleOnly),
        new(SwissArmyKnife, "Swiss Army Knife",
            "Most holes where this golfer had a drive, an approach and a putt used.",
            false, Needs.ShotSplit, ScrambleOnly),
        new(Cheerleader, "Cheerleader",
            "Smallest share of the team's shots used, weighted by team size. A good-natured booby prize.",
            false, Needs.Totals, ScrambleOnly),

        // ── Stableford ──────────────────────────────────────────────────────
        new(PointsLeader, "Points Leader",
            "Most Stableford points of their own.",
            true, Needs.Pars, StablefordOnly),

        // ── Best Ball ───────────────────────────────────────────────────────
        new(Anchor, "Anchor",
            "Most holes where this golfer's score was the one the team counted. A tie for the team's best counts for everyone tied.",
            true, Needs.Totals, BestBallOnly),
        new(CarriedTheTeam, "Carried the Team",
            "Most holes where this golfer alone had the team's best score.",
            false, Needs.Totals, BestBallOnly),
        new(Clutch, "Clutch",
            "Most holes where this golfer made par or better while every teammate made bogey or worse.",
            true, Needs.Pars, BestBallOnly),

        // ── Every own-ball format ───────────────────────────────────────────
        new(FlatStick, "Flat Stick",
            "Fewest putts per hole. Needs putts on at least half the holes.",
            true, Needs.ShotSplit, OwnBall),
        new(ParMachine, "Par Machine",
            "Most holes at par or better.",
            true, Needs.Pars, OwnBall),
        new(BirdieHunter, "Birdie Hunter",
            "Most birdies or better.",
            true, Needs.Pars, OwnBall),
        new(DanceFloor, "On the Dance Floor",
            "Most greens in regulation: on the green in two under par, such as two shots on a par 4.",
            false, Needs.Pars, OwnBall),
        new(NoThreePutts, "No Three-Jacks",
            "Fewest three-putts; ties go to fewer putts per hole. Needs putts on at least half the holes.",
            false, Needs.ShotSplit, OwnBall),
        new(BounceBack, "Bounce Back",
            "Most holes at par or better straight after a bogey or worse.",
            false, Needs.Pars, OwnBall),
        new(HotStreak, "Hot Streak",
            "Longest run of holes in a row at par or better, in the order the team played them.",
            true, Needs.Pars, OwnBall),
        new(ComebackKid, "Comeback Kid",
            "Biggest improvement against par from the front nine to the back nine.",
            false, Needs.Pars, OwnBall, MinEventHoles: 18),
        new(StrongFinish, "Strong Finish",
            "Best score against par on the team's last three holes.",
            false, Needs.Pars, OwnBall),
        new(SteadyEddie, "Steady Eddie",
            "Fewest double bogeys or worse; ties go to the better score against par. Needs at least half the holes.",
            false, Needs.Pars, OwnBall),
        new(Snowman, "Snowman",
            "Highest score on a single hole. A good-natured booby prize.",
            false, Needs.Totals, OwnBall),
    ];

    private static readonly Dictionary<string, Definition> ByKey =
        All.ToDictionary(d => d.Key, StringComparer.Ordinal);

    public static Definition? Find(string key) => ByKey.GetValueOrDefault(key);

    /// <summary>The awards an event of this format and length offers, in catalog order.</summary>
    public static IReadOnlyList<Definition> ForEvent(EventFormat format, int eventHoles) =>
        All.Where(d => d.AppliesTo(format, eventHoles)).ToList();
}
